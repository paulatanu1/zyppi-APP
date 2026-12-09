import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/config/env.dart';
import 'package:zippy/core/data/mock/mock_data_source.dart';
import 'package:zippy/core/data/profile_repository.dart';
import 'package:zippy/core/data/firebase_profile_repository_impl.dart';
import 'package:zippy/core/domain/profile.dart';
import 'package:zippy/core/firebase/firebase_setup.dart';

class MockProfileRepository implements ProfileRepository {
  Profile? _override;

  @override
  Future<Profile> fetchProfile() async {
    await MockDataSource.simulateLatency();

    if (_override != null) return _override!;

    final json = await MockDataSource.loadJsonMap('assets/mock/profile.json');
    return Profile.fromJson(json);
  }

  @override
  Future<void> updateProfile(Profile profile) async {
    await MockDataSource.simulateLatency();
    _override = profile;
  }

  @override
  Future<void> updatePreferences(Profile profile) async {
    await MockDataSource.simulateLatency();
    _override = profile;
  }

  @override
  Future<void> changePhone(String phone) => savePhone(phone);

  @override
  Future<void> savePhone(String phone, {String? fullName}) async {
    final current = await fetchProfile();
    _override = current.copyWith(
      phone: phone,
      fullName: fullName ?? current.fullName,
    );
  }
}

final profileRepositoryProvider = Provider<ProfileRepository>(
  (ref) => Env.isMockDataSource
      ? MockProfileRepository()
      : FirebaseProfileRepository(
          FirebaseAuth.instance,
          FirebaseFirestore.instance,
          zyppiFunctions(),
        ),
);
